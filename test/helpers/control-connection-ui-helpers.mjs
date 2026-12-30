import { bundleUiModule } from './host-target-ui-harness.mjs';

export const FAKE_FP = 'a1b2c3d4'.repeat(8);
export const FAKE_PAIR_CODE = 'gtd-pair://v1/fakeSyntheticPayloadForUnitTestsOnly';

export const DISCONNECT_TEST_EXPORTS = `
  export { __mount, createElement, useRef } from 'react';
  export { ToastProvider, useToast } from '@/components/ui/toaster';
  export { TooltipProvider } from '@/components/ui/tooltip';
  export { useThinClientDisconnect } from '@/hooks/useThinClientDisconnect';
`;

export async function loadTabUi(t) {
  return bundleUiModule(
    t,
    `${DISCONNECT_TEST_EXPORTS}
     export { ControlConnectionTab, formatShortFp, validateControlConnectionDraft, validateControlServerDraft } from '@/components/settings/ControlConnectionTab';`
  );
}

export function mountWithDisconnectContainer(ui, Component, props) {
  function DisconnectTestContainer(containerProps) {
    const { toast } = ui.useToast();
    const stateRef = ui.useRef(null);
    stateRef.current = {
      controlMode:
        containerProps.controlMode ?? (containerProps.isThinClient ? 'thin-client' : 'control'),
      connectionState:
        containerProps.connectionState ?? (containerProps.isOffline ? 'control_offline' : 'online'),
      centerNodeId: containerProps.centerNodeId || '',
      config: {
        controlClient:
          containerProps.controlClient ??
          containerProps.globalConfig?.controlClient ??
          (containerProps.expectedPubKeyFp ? { expectedPubKeyFp: containerProps.expectedPubKeyFp } : undefined),
      },
    };
    const disconnect = ui.useThinClientDisconnect({
      stateRef,
      callUiTool: containerProps.callUiTool,
      onStateUpdated: containerProps.onStateUpdated,
      onDisconnectSuccess: containerProps.onDisconnectSuccess,
      onDisconnectNotice: containerProps.onDisconnectNotice,
      toast,
    });
    return ui.createElement(Component, {
      disconnecting: disconnect.disconnecting,
      disconnectError: disconnect.disconnectError,
      disconnectSuccessSeq: disconnect.disconnectSuccessSeq,
      onClearDisconnectError: disconnect.clearDisconnectError,
      onDisconnectThinClient: disconnect.executeDisconnect,
      onPairingCompleted: disconnect.markPairingChanged,
      ...containerProps,
    });
  }

  return ui.__mount(
    (p) => {
      const inner = ui.createElement(DisconnectTestContainer, p);
      const withTooltip = ui.TooltipProvider
        ? ui.createElement(ui.TooltipProvider, null, inner)
        : inner;
      return ui.createElement(ui.ToastProvider, null, withTooltip);
    },
    props
  );
}

export function mountTab(ui, props) {
  return mountWithDisconnectContainer(ui, ui.ControlConnectionTab, props);
}

export function mountPairCard(ui, props) {
  return mountWithDisconnectContainer(ui, ui.ThinClientPairCard, props);
}

export function mountSettingsDialog(ui, props) {
  return mountWithDisconnectContainer(ui, ui.SettingsDialog, props);
}

export function findButtonByText(m, textRe) {
  return m.findAll(
    (n) => n.tag === 'button' && textRe.test(m.textOf(n))
  )[0];
}

export function findButtonsByText(m, textRe) {
  return m.findAll((n) => n.tag === 'button' && textRe.test(m.textOf(n)));
}

export function findButtonByAriaLabel(m, label) {
  return m.findAll((n) => n.tag === 'button' && n.props?.['aria-label'] === label)[0];
}
