import { Event } from "./imports/common";

export function createEventsFromList<T>(list: readonly T[]) {
  return list.reduce((acc: any, cur: T) => {
    acc[cur] = new Event();
    return acc;
  }, {});
}
