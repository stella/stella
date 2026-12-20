import * as React from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { InputOTP, InputOTPGroup, InputOTPSlot } = await import("./input-otp");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderSixDigitOtp = (
  props: Partial<React.ComponentProps<typeof InputOTP>> = {},
) =>
  render(
    <InputOTP aria-label="Verification code" maxLength={6} {...props}>
      <InputOTPGroup>
        <InputOTPSlot index={0} />
        <InputOTPSlot index={1} />
        <InputOTPSlot index={2} />
        <InputOTPSlot index={3} />
        <InputOTPSlot index={4} />
        <InputOTPSlot index={5} />
      </InputOTPGroup>
    </InputOTP>,
  );

describe("InputOTP", () => {
  test("renders characters into slots and fires onComplete once at maxLength", () => {
    const onComplete = mock((_value: string): void => {});
    const Controlled = () => {
      const [code, setCode] = React.useState("");
      return (
        <InputOTP
          aria-label="Verification code"
          maxLength={6}
          onChange={setCode}
          onComplete={onComplete}
          value={code}
        >
          <InputOTPGroup>
            {[0, 1, 2, 3, 4, 5].map((index) => (
              <InputOTPSlot index={index} key={index} />
            ))}
          </InputOTPGroup>
        </InputOTP>
      );
    };

    const { container, getByLabelText } = render(<Controlled />);
    const input = getByLabelText("Verification code");

    fireEvent.change(input, { target: { value: "123" } });
    const slots = [
      ...container.querySelectorAll('[data-slot="input-otp-slot"]'),
    ];
    expect(slots.map((slot) => slot.textContent)).toEqual([
      "1",
      "2",
      "3",
      "",
      "",
      "",
    ]);
    expect(onComplete).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "123456" } });
    expect(slots.map((slot) => slot.textContent)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith("123456");

    // Re-emitting the same completed value does not fire onComplete again.
    fireEvent.change(input, { target: { value: "1234567" } });
    expect(onComplete).toHaveBeenCalledTimes(1);

    // Editing down and completing again fires onComplete again.
    fireEvent.change(input, { target: { value: "12345" } });
    fireEvent.change(input, { target: { value: "123459" } });
    expect(onComplete).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenLastCalledWith("123459");
  });

  test("enforces pattern and supports pasteTransformer in uncontrolled mode", () => {
    const onChange = mock((_value: string): void => {});
    const { container, getByLabelText } = renderSixDigitOtp({
      onChange,
      pasteTransformer: (pasted) => pasted.replaceAll("-", ""),
      pattern: "^\\d+$",
    });
    const input = getByLabelText("Verification code");

    fireEvent.change(input, { target: { value: "12a" } });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.paste(input, {
      clipboardData: { getData: () => "123-456" },
    });
    expect(onChange).toHaveBeenCalledWith("123456");
    const slots = [
      ...container.querySelectorAll('[data-slot="input-otp-slot"]'),
    ];
    expect(slots.map((slot) => slot.textContent)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]);
  });

  test("marks the active slot and fake caret while focused", () => {
    const { container, getByLabelText } = renderSixDigitOtp();
    const input = getByLabelText("Verification code");

    fireEvent.focus(input);
    const slots = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-slot="input-otp-slot"]',
      ),
    ];
    expect(slots.at(0)?.dataset["active"]).toBe("true");
    expect(slots.at(1)?.dataset["active"]).toBe("false");

    fireEvent.blur(input);
    expect(slots.at(0)?.dataset["active"]).toBe("false");
  });

  test("fires onComplete again when a controlled parent clears the value externally", () => {
    const onComplete = mock((_value: string): void => {});
    const Controlled = () => {
      const [code, setCode] = React.useState("");
      return (
        <>
          <button type="button" onClick={() => setCode("")}>
            Clear code
          </button>
          <InputOTP
            aria-label="Verification code"
            maxLength={6}
            onChange={setCode}
            onComplete={onComplete}
            value={code}
          >
            <InputOTPGroup>
              {[0, 1, 2, 3, 4, 5].map((index) => (
                <InputOTPSlot index={index} key={index} />
              ))}
            </InputOTPGroup>
          </InputOTP>
        </>
      );
    };

    const { getByLabelText, getByRole } = render(<Controlled />);
    const input = getByLabelText("Verification code");

    fireEvent.change(input, { target: { value: "654321" } });
    expect(onComplete).toHaveBeenCalledTimes(1);

    fireEvent.click(getByRole("button", { name: "Clear code" }));

    fireEvent.change(input, { target: { value: "654321" } });
    expect(onComplete).toHaveBeenCalledTimes(2);
  });

  test("does not mutate value on paste when readOnly", () => {
    const onChange = mock((_value: string): void => {});
    const { getByLabelText } = renderSixDigitOtp({
      onChange,
      pasteTransformer: (pasted) => pasted.replaceAll("-", ""),
      readOnly: true,
    });
    const input = getByLabelText("Verification code");

    fireEvent.paste(input, {
      clipboardData: { getData: () => "123-456" },
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});
