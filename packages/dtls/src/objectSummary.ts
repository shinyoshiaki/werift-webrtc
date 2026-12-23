import { dumpBuffer } from "./helper";

/**
 * Number / string / Buffer own properties of `obj`, for debug logs.
 * Kept out of helper.ts: `Object.entries` on an arbitrary object is not
 * buildable with the Sans-I/O scriptc `--lib` build.
 */
export const getObjectSummary = (obj: any) =>
  Object.entries({ ...obj }).reduce((acc: any, [key, value]) => {
    if (typeof value === "number" || typeof value === "string") {
      acc[key] = value;
    }
    if (Buffer.isBuffer(value)) {
      acc[key] = dumpBuffer(value);
    }
    return acc;
  }, {});
