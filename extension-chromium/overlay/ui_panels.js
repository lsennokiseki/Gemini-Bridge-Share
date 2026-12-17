import { createApprovalCardPanel } from "./panels/approval_card.js";
import { createDrawerPermissionsPanel } from "./panels/drawer_permissions.js";
import { createDrawerShellPanel } from "./panels/drawer_shell.js";
import { createProjectSwitcherPanel } from "./panels/project_switcher.js";
import { createWebConsentUiPanel } from "./panels/web_consent_ui.js";
import { createWorkspaceModalsPanel } from "./panels/workspace_modals.js";

/**
 * Thin facade assembling the 6 UI panel submodules while preserving
 * 100% backward compatibility with the original createUiPanelsController API.
 */
export function createUiPanelsController(ctx) {
  const approvalCard = createApprovalCardPanel(ctx);
  const drawerPermissions = createDrawerPermissionsPanel(ctx);
  const workspaceModals = createWorkspaceModalsPanel(ctx);
  const webConsentUi = createWebConsentUiPanel(ctx);
  const projectSwitcher = createProjectSwitcherPanel(ctx);
  const drawerShell = createDrawerShellPanel(ctx, {
    drawerPermissions,
    workspaceModals,
  });

  return {
    canAddWorkspace: workspaceModals.canAddWorkspace,
    openWorkspaceAddForm: workspaceModals.openWorkspaceAddForm,
    submitWorkspaceAdd: workspaceModals.submitWorkspaceAdd,
    renderApprovalCard: approvalCard.renderApprovalCard,
    renderRiskConfirmBox: workspaceModals.renderRiskConfirmBox,
    renderWorkspaceAddBox: workspaceModals.renderWorkspaceAddBox,
    renderDrawer: drawerShell.renderDrawer,
    syncHijackedCards: webConsentUi.syncHijackedCards,
    isButtonStillActionable: webConsentUi.isButtonStillActionable,
    safeClickHiddenCardButton: webConsentUi.safeClickHiddenCardButton,
    actOnWebConsentCard: webConsentUi.actOnWebConsentCard,
    renderWebConsentCard: webConsentUi.renderWebConsentCard,
    renderConnectorPickerCard: workspaceModals.renderConnectorPickerCard,
    renderQuickProjectMenu: projectSwitcher.renderQuickProjectMenu,
    renderProjectMismatchCard: workspaceModals.renderProjectMismatchCard,
    formatRecentAlert: projectSwitcher.formatRecentAlert,
    destroy: () => {
      webConsentUi.destroy();
    },
  };
}
