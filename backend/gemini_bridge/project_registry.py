import contextvars
from contextlib import contextmanager
import hashlib
import json
import os
import subprocess
import shutil
from pathlib import Path

from .files import build_path_guard
from .platform_files import validate_windows_path


def find_git() -> str | None:
    configured = os.environ.get("GEMINI_GIT_BIN")
    if configured:
        return shutil.which(configured)
    if os.name != "nt":
        for candidate in (Path.home() / "bin/git", Path("/usr/bin/git")):
            if candidate.is_file():
                return str(candidate)
    return shutil.which("git")


def require_git():
    binary = find_git()
    if binary is None:
        raise FileNotFoundError("Git is unavailable. Install Git or set GEMINI_GIT_BIN to its executable.")
    return binary


def git(checkout, *args):
    env = {"PATH": os.environ.get("PATH", os.defpath), "LC_ALL": "C", "GIT_OPTIONAL_LOCKS": "0",
           "GIT_TERMINAL_PROMPT": "0"}
    if os.name == "nt":
        from .windows_jobs import environment
        env = environment() | env
    kwargs = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
    return subprocess.run(
        [require_git(), "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", str(checkout), *args],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=12, **kwargs,
    ).stdout


def git_has_head(path):
    try:
        git(path, "rev-parse", "--verify", "HEAD")
    except subprocess.CalledProcessError:
        return False
    return True


_HINT_MANIFESTS = (
    "pyproject.toml", "requirements.txt", "setup.py", "pytest.ini",
    "package.json", "tsconfig.json", "pnpm-lock.yaml", "package-lock.json",
    "yarn.lock", "Cargo.toml", "go.mod", "Makefile",
)
_HINT_DIRS = (
    "src", "backend", "frontend", "tests", "test", "docs", "scripts",
    "extension-chromium", "templates",
)
_HINT_MAX_BYTES = 600


def _hints_byte_len(hints: dict[str, object]) -> int:
    return len(json.dumps(hints, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _collect_project_hints(checkout: Path) -> dict[str, object]:
    """Deterministic, zero-shell root-only repository fingerprint (<10ms, <=600 bytes)."""
    manifests: list[str] = []
    for name in _HINT_MANIFESTS:
        candidate = checkout / name
        try:
            if not candidate.is_symlink() and candidate.is_file():
                manifests.append(name)
        except OSError:
            continue

    dirs: list[str] = []
    for name in _HINT_DIRS:
        candidate = checkout / name
        try:
            if not candidate.is_symlink() and candidate.is_dir():
                dirs.append(name)
        except OSError:
            continue

    manifest_set = set(manifests)
    dir_set = set(dirs)
    stacks: list[str] = []
    if manifest_set & {"pyproject.toml", "requirements.txt", "setup.py", "pytest.ini"}:
        stacks.append("python")
    if manifest_set & {"package.json", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"}:
        stacks.append("node")
    if "tsconfig.json" in manifest_set:
        stacks.append("typescript")
    if "Cargo.toml" in manifest_set:
        stacks.append("rust")
    if "go.mod" in manifest_set:
        stacks.append("go")

    npm_scripts: list[str] = []
    pkg_path = checkout / "package.json"
    try:
        if not pkg_path.is_symlink() and pkg_path.is_file() and pkg_path.stat().st_size <= 64 * 1024:
            pkg_data = json.loads(pkg_path.read_text(encoding="utf-8"))
            if isinstance(pkg_data, dict) and isinstance(pkg_data.get("scripts"), dict):
                npm_scripts = [str(k)[:40] for k in list(pkg_data["scripts"].keys())[:12]]
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        npm_scripts = []

    extension_version = ""
    for rel_parts in (("extension-chromium", "manifest.json"), ("manifest.json",)):
        try:
            if len(rel_parts) == 2 and (checkout / rel_parts[0]).is_symlink():
                continue
            mf_path = checkout.joinpath(*rel_parts)
            if not mf_path.is_symlink() and mf_path.is_file() and mf_path.stat().st_size <= 32 * 1024:
                mf_data = json.loads(mf_path.read_text(encoding="utf-8"))
                if isinstance(mf_data, dict):
                    raw_ver = mf_data.get("version_name") or mf_data.get("version")
                    if isinstance(raw_ver, str) and raw_ver.strip():
                        extension_version = raw_ver.strip()[:48]
                        break
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue

    if ("extension-chromium" in dir_set or extension_version) and "chromium-extension" not in stacks:
        stacks.append("chromium-extension")

    hints: dict[str, object] = {
        "manifests": manifests,
        "dirs": dirs,
        "stacks": stacks,
    }
    if npm_scripts:
        hints["npm_scripts"] = npm_scripts
    if extension_version:
        hints["extension_version"] = extension_version

    while _hints_byte_len(hints) > _HINT_MAX_BYTES:
        if "npm_scripts" in hints and isinstance(hints["npm_scripts"], list) and hints["npm_scripts"]:
            hints["npm_scripts"].pop()
            if not hints["npm_scripts"]:
                del hints["npm_scripts"]
        elif manifests:
            manifests.pop()
        elif dirs:
            dirs.pop()
        elif "extension_version" in hints:
            del hints["extension_version"]
        elif stacks:
            stacks.pop()
        else:
            break
    return hints


class Projects:
    """The owner registers trusted checkouts and task commands outside the shared root."""
    def __init__(self, config, root, bridge):
        self._snapshot = contextvars.ContextVar("project_registry_snapshot", default=None)
        self._config = json.loads(Path(config).read_text(encoding="utf-8"))
        self.guard, self.protected = build_path_guard(root, bridge)

    @property
    def config(self):
        return self._snapshot.get() or self._config

    @config.setter
    def config(self, value):
        self._config = value

    @contextmanager
    def snapshot(self):
        token = self._snapshot.set(self.config)
        try:
            yield
        finally:
            self._snapshot.reset(token)

    def checkouts(self, main):
        result = {}
        git_entry = main / ".git"
        if git_entry.is_dir():
            wt_dir = git_entry / "worktrees"
            try:
                has_linked = wt_dir.is_dir() and any(wt_dir.iterdir())
            except OSError:
                has_linked = True
            if not has_linked:
                return {main: "(main)"}
        if not find_git():
            return result
        for record in git(main, "worktree", "list", "--porcelain", "-z").split(b"\x00\x00"):
            parts = record.split(b"\0")
            if not parts[0].startswith(b"worktree ") or any(p.startswith(b"prunable") for p in parts):
                continue
            try:
                path = self.guard(os.fsdecode(parts[0][9:]))
            except PermissionError:
                continue
            ref = next((os.fsdecode(p[7:]).removeprefix("refs/heads/") for p in parts if p.startswith(b"branch ")), "(detached)")
            result[path] = ref
        return result

    def select(self, project=None, worktree=None, *, checkouts=None, allow_default=False):
        projects = self.config.get("projects") or {}
        if not project and not allow_default and len(projects) > 1:
            raise ValueError(
                "Multiple projects are registered. Pass an explicit `project` argument "
                f"(one of {list(projects)}) or an absolute path to avoid cross-chat interference; "
                "call `file_access_scope(project=...)` first if unsure."
            )
        name = project or self.config["default"]
        spec = projects.get(name)
        if not spec:
            raise ValueError(f"Unknown registered project {name!r}. Choose from {list(projects)}.")
        main = self.guard(spec["root"])
        target = main if worktree is None else self.guard(worktree)
        if target != main:
            lookup = self.checkouts if checkouts is None else checkouts
            if target not in lookup(main):
                raise ValueError("Use the absolute path of an existing linked worktree of this project.")
        if not target.is_dir():
            raise FileNotFoundError(f"Checkout is not available: {target}")
        return name, spec, target

    def file_path(self, value, project=None):
        path = Path(value).expanduser()
        if not path.is_absolute():
            _, _, checkout = self.select(project)
            return self.path(checkout, path)
        if project:
            _, _, checkout = self.select(project)
            return self.path(checkout, str(path))
        return self.guard(str(path))

    def path(self, checkout, value):
        if os.name == "nt":
            validate_windows_path(value)
        rel = Path(value)
        if any(part.casefold() == ".git" for part in rel.parts):
            raise PermissionError("Git metadata is not a project document.")
        p = self.guard(str(checkout / rel))
        if not p.is_relative_to(checkout) or any(part.casefold() == ".git" for part in p.relative_to(checkout).parts):
            raise PermissionError("Path must stay in the selected checkout, outside .git.")
        return p

    def collect_instruction_bundle(self, checkout, spec, *, max_chars_per_file=12000, max_total_chars=None):
        """Scan project instruction files, return bounded items plus raw-content SHA-256."""
        auto_names = ("AGENTS.md", "Agents.md", "GEMINI.md", "CLAUDE.md")
        inst_paths = []
        seen_inst = set()
        for p in (spec.get("instructions") or ()):
            resolved = self.path(checkout, p)
            key = os.path.normcase(str(resolved))
            if key not in seen_inst:
                seen_inst.add(key)
                inst_paths.append(resolved)
        for fname in auto_names:
            candidate = checkout / fname
            try:
                if candidate.is_file():
                    resolved = self.path(checkout, fname)
                    key = os.path.normcase(str(resolved))
                    if key not in seen_inst:
                        seen_inst.add(key)
                        inst_paths.append(resolved)
            except OSError:
                continue
        digest = hashlib.sha256()
        items = []
        remaining = max_total_chars
        for ip in inst_paths:
            try:
                if not ip.is_file():
                    continue
                full_text = ip.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            digest.update(os.fsencode(str(ip)))
            digest.update(b"\0")
            digest.update(full_text.encode("utf-8", errors="replace"))
            digest.update(b"\0")
            if remaining is not None and remaining <= 0:
                continue
            limit = max_chars_per_file if remaining is None else min(max_chars_per_file, remaining)
            truncated = len(full_text) > limit
            if truncated:
                omitted = len(full_text) - limit
                if max_total_chars is None:
                    text = full_text[:limit] + "\n...[truncated]"
                else:
                    text = (
                        full_text[:limit]
                        + f"\n...[truncated: omitted {omitted} chars; call read_lines(path=..., project=...) for full rules]"
                    )
            else:
                text = full_text
            if remaining is not None:
                remaining -= min(len(full_text), limit)
            items.append({"path": str(ip), "content": text, "truncated": truncated})
        return {"paths": [str(p) for p in inst_paths], "items": items, "content_hash": digest.hexdigest()}

    def describe(self, project=None, worktree=None):
        name, spec, path = self.select(project, worktree, allow_default=True)
        if (path / ".git").exists() and find_git():
            head = git(path, "rev-parse", "--short", "HEAD").decode().strip() if git_has_head(path) else None
            branch = git(path, "branch", "--show-current").decode().strip() or "(detached)"
            entries = git(path, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal")
            changes = [os.fsdecode(entry) for entry in entries.split(b"\0") if entry]
            trees = self.checkouts(self.guard(spec["root"]))
        else:
            head, branch, changes, trees = None, None, [], {}
        bundle = self.collect_instruction_bundle(path, spec, max_chars_per_file=12000, max_total_chars=None)
        return {"project": name, "registered_projects": list(self.config["projects"]),
                "checkout": str(path), "default_checkout": spec["root"], "branch": branch, "head": head,
                "changes": changes[:80], "change_count": len(changes),
                "worktrees": [{"path": str(p), "branch": b} for p, b in list(trees.items())[:64]],
                "worktree_count": len(trees),
                "instructions": bundle["paths"],
                "instruction_contents": [{"path": x["path"], "content": x["content"]} for x in bundle["items"]],
                "project_hints": _collect_project_hints(path),
                "tasks": {k: {"timeout_seconds": v["timeout"]} for k, v in spec["tasks"].items()},
                "path_rule": "read_lines/apply_patch use this checkout for relative paths. "
                             "Pass the same explicit worktree to each project tool; selection is not shared."}
