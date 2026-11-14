/**
 * Media Capture and Streams `OverconstrainedError`.
 * WPT `overconstrainederror.html` requires a DOMException subclass with `constraint`.
 *
 * Kept out of errors.ts: `extends DOMException` is not buildable with the
 * Sans-I/O scriptc `--lib` build, while the rest of errors.ts is.
 */
export class OverconstrainedError extends DOMException {
  readonly constraint: string;

  constructor(constraint: string, message = "") {
    super(message, "OverconstrainedError");
    Object.setPrototypeOf(this, new.target.prototype);
    this.constraint = constraint;
  }
}
