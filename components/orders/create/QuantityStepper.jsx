import { Icon, InlineError } from "@shopify/polaris";
import { MinusIcon, PlusIcon } from "@shopify/polaris-icons";
import { MAX_QUANTITY, westernDigits } from "../logic";

// − [ 2 ] +   Tap the buttons, type a number, or use ↑ / ↓.
export function QuantityStepper({ id, label, value, onChange, error, disabled }) {
  const current = Number(westernDigits(value)) || 0;
  const step = (delta) => onChange(String(Math.min(MAX_QUANTITY, Math.max(1, current + delta))));

  return (
    <div className="ord-stepper-wrap">
      <div className={"ord-stepper" + (error ? " ord-stepper--error" : "")} role="group" aria-label={label}>
        <button type="button" className="ord-stepper__btn" aria-label="Decrease quantity" onClick={() => step(-1)} disabled={disabled || current <= 1}>
          <Icon source={MinusIcon} />
        </button>
        <input
          id={id}
          className="ord-stepper__input"
          inputMode="numeric"
          autoComplete="off"
          aria-label={label}
          aria-invalid={Boolean(error)}
          value={value}
          disabled={disabled}
          onFocus={(e) => e.target.select()}
          onChange={(e) => onChange(e.target.value.replace(/[^\d\u0660-\u0669\u06f0-\u06f9]/g, "").slice(0, 3))}
          onBlur={() => current < 1 && onChange("1")}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              step(e.key === "ArrowUp" ? 1 : -1);
            }
          }}
        />
        <button type="button" className="ord-stepper__btn" aria-label="Increase quantity" onClick={() => step(1)} disabled={disabled || current >= MAX_QUANTITY}>
          <Icon source={PlusIcon} />
        </button>
      </div>
      {error && <InlineError message={error} fieldID={id} />}
    </div>
  );
}
