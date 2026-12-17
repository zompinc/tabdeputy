import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { extensionSource } from "./helpers/extension-sources.mts";

// The rule for which form fields hold secrets is written three times. The
// snapshot applies it in the extension's isolated world, the trace interceptor
// in the page's own world, and the hand-off's field reader in a function sent
// into each frame, and none can read another's scope. These tests are the
// reason that is tolerable: the two copies must be the same text, and both must
// behave the same way.

const BEGIN = "// BEGIN sensitive-field-rule";
const END = "// END sensitive-field-rule";

function ruleBlock(file: string): string {
    const text = extensionSource(file);
    const start = text.indexOf(BEGIN);
    const end = text.indexOf(END);
    assert.ok(start !== -1 && end > start, `${file} should mark the sensitive field rule`);
    return text.slice(start + BEGIN.length, end).trim();
}

type FieldDescriptor = { tag: string; type: string | undefined; autocomplete: string | null; hints: (string | null)[] };

const COPIES = ["content-snapshot.js", "trace-interceptor.js", "background-page.js"];

function loadRule(file: string): (descriptor: FieldDescriptor) => boolean {
    const context = vm.createContext({});
    vm.runInContext(`${ruleBlock(file)}\nthis.isSensitiveField = isSensitiveField;`, context);
    return context.isSensitiveField;
}

test("every copy of the rule is the same text", () => {
    for (const file of COPIES.slice(1)) {
        assert.equal(ruleBlock(file), ruleBlock(COPIES[0]), file);
    }
});

const CASES: [FieldDescriptor, boolean][] = [
    // [descriptor, sensitive]
    [{ tag: "input", type: "password", autocomplete: null, hints: [] }, true],
    [{ tag: "input", type: "PASSWORD", autocomplete: null, hints: [] }, true],
    [{ tag: "input", type: "text", autocomplete: "section-x cc-csc", hints: [] }, true],
    [{ tag: "input", type: "text", autocomplete: "one-time-code", hints: [] }, true],
    [{ tag: "textarea", type: undefined, autocomplete: null, hints: ["recovery_secret"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["confirmPassword"] }, true],
    [{ tag: "input", type: "tel", autocomplete: null, hints: [null, "", "Enter your PIN"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["OTPCode"] }, true],
    // Card, key and national id names the earlier list missed, in the several
    // spellings a form uses for them.
    [{ tag: "input", type: "text", autocomplete: null, hints: ["card_number"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["cardNumber"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["CARDNUMBER"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["ccnum"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["credit-card"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["api_key"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["x-api-key"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["apiKey"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["privateKey"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["IBAN"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["Social security number"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["ssn"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["Card number"] }, true],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["card", "scorecard title", "keyboard"] }, false],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["shipping"] }, false],
    [{ tag: "input", type: "text", autocomplete: null, hints: ["passenger", "compass", "bypass"] }, false],
    [{ tag: "input", type: "checkbox", autocomplete: null, hints: ["remember_token"] }, false],
    [{ tag: "input", type: "submit", autocomplete: null, hints: ["token"] }, false],
    [{ tag: "div", type: "password", autocomplete: null, hints: ["token"] }, false],
    [{ tag: "select", type: "text", autocomplete: "cc-number", hints: [] }, false],
];

for (const file of COPIES) {
    test(`${file} classifies fields the same way`, () => {
        const isSensitiveField = loadRule(file);
        for (const [descriptor, expected] of CASES) {
            assert.equal(
                isSensitiveField(descriptor),
                expected,
                `${JSON.stringify(descriptor)} should be ${expected ? "sensitive" : "readable"}`
            );
        }
    });
}
