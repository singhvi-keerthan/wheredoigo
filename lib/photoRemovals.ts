export interface PhotoRemoval {
  placeId: string;
  photoId: string;
}

export interface PhotoRemovalState {
  removed: PhotoRemoval[];
  retired: string[];
  cleanup: boolean;
  namespace?: string;
}

export const PHOTO_REMOVALS_PER_REQUEST = 100;

export function validPhotoId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,1024}$/.test(value) && value !== "." && value !== "..";
}

export function validPhotoRemoval(value: unknown): value is PhotoRemoval {
  if (!value || typeof value !== "object") return false;
  const { placeId, photoId } = value as Partial<PhotoRemoval>;
  return typeof placeId === "string" && placeId.length > 0 && placeId.length <= 1024 && validPhotoId(photoId);
}

const queueKey = (owner: string) => `wheredoigokeerthan.sync.photoRemovals.${owner}`;
const removalKey = ({ placeId, photoId }: PhotoRemoval) => JSON.stringify([placeId, photoId]);

export function pendingPhotoRemovals(storage: Storage, owner: string): PhotoRemoval[] {
  try {
    const saved: unknown = JSON.parse(storage.getItem(queueKey(owner)) ?? "[]");
    return Array.isArray(saved) ? saved.filter(validPhotoRemoval) : [];
  } catch {
    return [];
  }
}

// Call under the library write lock, together with the local edit.
export function queuePhotoRemoval(storage: Storage, owner: string, removal: PhotoRemoval) {
  const pending = pendingPhotoRemovals(storage, owner);
  if (!pending.some((r) => removalKey(r) === removalKey(removal))) {
    storage.setItem(queueKey(owner), JSON.stringify([...pending, removal]));
  }
}

export function acknowledgePhotoRemovals(storage: Storage, owner: string, accepted: PhotoRemoval[]) {
  const keys = new Set(accepted.map(removalKey));
  const remaining = pendingPhotoRemovals(storage, owner).filter((r) => !keys.has(removalKey(r)));
  if (remaining.length) storage.setItem(queueKey(owner), JSON.stringify(remaining));
  else storage.removeItem(queueKey(owner));
}

export function clearPhotoRemovals(storage: Storage, owner: string) {
  storage.removeItem(queueKey(owner));
}
