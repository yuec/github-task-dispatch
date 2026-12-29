import { bundleUiModule } from './host-target-ui-harness.mjs';

export const FAKE_FP = 'a1b2c3d4'.repeat(8);
export const FAKE_PAIR_CODE = 'gtd-pair://v1/fakeSyntheticPayloadForUnitTestsOnly';

export async function loadTabUi(t) {
  return bundleUiModule(
    t,
    `export { __mount, createElement } from 'react';
     export { ToastProvider } from '@/components/ui/toaster';
     export { ControlConnectionTab, formatShortFp, validateControlConnectionDraft, validateControlServerDraft } from '@/components/settings/ControlConnectionTab';`
  );
}

export function mountTab(ui, props) {
  return ui.__mount(
    (p) =>
      ui.createElement(
        ui.ToastProvider,
        null,
        ui.createElement(ui.ControlConnectionTab, p)
      ),
    props
  );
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
