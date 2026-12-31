import { describe, it } from "vitest";

import { expectLint } from "../test-harness.ts";

const rule = "require-disposable-render";
const browser = "Widget.browser.test.tsx";

describe(rule, () => {
    it("checks browser specs", () =>
        expectLint(
            rule,
            "beforeEach(setup)",
            true,
            [],
            "Widget.browser.spec.jsx",
        ));
    it.each([
        "const screen = await render(Widget);",
        'import { render as mount } from "../test/render"; await mount(Widget);',
        "await using screen = render(Widget);",
        'import { createRoot } from "react-dom/client";',
        'import { act as flush } from "react";',
        'import * as React from "react"; React.act(update);',
        "globalThis.IS_REACT_ACT_ENVIRONMENT = true;",
        'window["IS_REACT_ACT_ENVIRONMENT"] = false;',
        'vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);',
        'import { beforeEach as setup } from "@effect/vitest";',
        'import * as vt from "vitest"; vt.afterAll(cleanup);',
        "afterEach(cleanup);",
    ])("rejects manual browser setup or teardown with %s", (source) =>
        expectLint(rule, source, true, [], browser),
    );

    it.each([
        "input.type(document.body, 'a')",
        "page.getByRole('button').nth(0).click()",
        "page.getByLabelText('Name').fill('Ada')",
    ])("rejects act around real input from %s", (input) =>
        expectLint(
            rule,
            `
            import { act as flush } from "../test/render.tsx";
            import { userEvent as input, page } from "vitest/browser";
            await flush(async () => ${input});
        `,
            true,
            [],
            browser,
        ),
    );

    it("allows disposable roots, direct input and deferred callbacks", () =>
        expectLint(
            rule,
            `
            import { act, render } from "../test/render";
            import { userEvent, page } from "vitest/browser";
            await using screen = await render(<Widget />);
            await userEvent.click(screen.getByRole("button"));
            await act(() => page.getByRole("button").element().click());
            await act(() => {
                const later = () => userEvent.click(document.body);
                store.setState({ later });
            });
        `,
            false,
            [],
            browser,
        ));

    it("leaves React and hooks alone outside browser tests", () =>
        expectLint(
            rule,
            'import "react-dom/client"; import { act } from "react"; beforeEach(setup);',
            false,
        ));
});
