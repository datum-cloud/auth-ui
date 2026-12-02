import { IdpButtonList } from '@/components/auth-form/idp-button-list';
import type { IdProvider } from '@/modules/auth/types';
import { MAXMIND_TOKEN_STORAGE_KEY } from '@/modules/fraud/maxmind-tracker';
import { setupI18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { mount } from 'cypress/react';
import { createMemoryRouter, RouterProvider } from 'react-router';

function withI18n(node: React.ReactNode) {
  const i18n = setupI18n({ locale: 'en', messages: { en: {} } });
  return <I18nProvider i18n={i18n}>{node}</I18nProvider>;
}

const google: IdProvider = { id: 'idp-1', name: 'Google', type: 'GOOGLE' };

function mountList() {
  // react-router's <Form> (used by IdpButtonList) requires a DATA router context
  // (useSubmit/useDataRouterContext) — plain cy.mount's MemoryRouter isn't enough.
  cy.mountRemixRoute(<IdpButtonList idps={[google]} csrf="csrf-tok" submittingIdpId={null} />);
}

describe('IdpButtonList — MaxMind device-tracking token threading', () => {
  beforeEach(() => {
    cy.window().then((win) => win.sessionStorage.clear());
  });

  it('includes a deviceTrackingToken hidden field carrying the mirrored MaxMind token when one is present', () => {
    cy.window().then((win) => {
      win.sessionStorage.setItem(MAXMIND_TOKEN_STORAGE_KEY, 'mm-button-token-1');
    });
    mountList();
    cy.get('input[name="deviceTrackingToken"]').should('have.value', 'mm-button-token-1');
  });

  it('omits the deviceTrackingToken field entirely when no token has been captured', () => {
    mountList();
    cy.get('input[name="idpId"]').should('exist'); // sanity: the form rendered
    cy.get('input[name="deviceTrackingToken"]').should('not.exist');
  });
});

describe('IdpButtonList — reCAPTCHA token on submit', () => {
  function mountWithAction(
    mintRecaptchaToken: (() => Promise<string | undefined>) | undefined,
    onSubmit: (form: FormData) => void
  ) {
    const router = createMemoryRouter(
      [
        {
          id: 'idp-list',
          path: '/signup',
          element: (
            <IdpButtonList
              idps={[google]}
              csrf="csrf-tok"
              submittingIdpId={null}
              mintRecaptchaToken={mintRecaptchaToken}
            />
          ),
          action: async ({ request }) => {
            onSubmit(await request.formData());
            return null;
          },
        },
      ],
      { initialEntries: ['/signup'] }
    );
    return mount(withI18n(<RouterProvider router={router} />));
  }

  it('mints at click and posts the token with the IdP form', () => {
    const submitted: FormData[] = [];
    const mint = cy.stub().resolves('tok-idp');
    mountWithAction(mint, (f) => submitted.push(f));
    cy.contains('button', 'Google').click();
    cy.wrap(submitted).should('have.length', 1);
    cy.then(() => {
      expect(mint).to.have.callCount(1);
      expect(submitted[0].get('intent')).to.equal('idp');
      expect(submitted[0].get('idpId')).to.equal('idp-1');
      expect(submitted[0].get('recaptchaToken')).to.equal('tok-idp');
    });
  });

  it('still submits when the mint comes back empty', () => {
    const submitted: FormData[] = [];
    mountWithAction(
      () => Promise.resolve(undefined),
      (f) => submitted.push(f)
    );
    cy.contains('button', 'Google').click();
    cy.wrap(submitted).should('have.length', 1);
    cy.then(() => expect(submitted[0].get('recaptchaToken')).to.equal(''));
  });

  it('sends no token field when reCAPTCHA is unconfigured', () => {
    const submitted: FormData[] = [];
    mountWithAction(undefined, (f) => submitted.push(f));
    cy.contains('button', 'Google').click();
    cy.wrap(submitted).should('have.length', 1);
    cy.then(() => expect(submitted[0].has('recaptchaToken')).to.equal(false));
  });
});
