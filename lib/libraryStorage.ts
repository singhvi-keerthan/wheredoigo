import { withPhotoStoreWrite } from "./photoStore";

export const OWNER_KEY = "wheredoigokeerthan.sync.owner";
export const LAST_OWNER_KEY = "wheredoigokeerthan.sync.lastOwner";

let account: string | undefined;

export function storedAccount(): string {
  try {
    const storage = globalThis.localStorage ?? window.localStorage;
    const owner = storage.getItem(OWNER_KEY);
    return owner ? `signed-in:${owner}` : `local:${storage.getItem(LAST_OWNER_KEY) ?? ""}`;
  } catch {
    return "";
  }
}

export function canWriteLibrary(): boolean {
  const current = storedAccount();
  account ??= current;
  return account === current;
}

export function adoptLibraryAccount(): void {
  account = storedAccount();
}


export function writeLibrary<T>(apply: () => T): T | Promise<T> {
  const locks = typeof window === "undefined" ? undefined : window.navigator?.locks;
  if (locks) {
    return locks.request("wheredoigokeerthan.library", { mode: "exclusive" }, apply);
  }
  if (typeof indexedDB !== "undefined") return withPhotoStoreWrite(apply);
  return apply();
}
