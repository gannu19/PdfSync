export type OwnedBookFilter = {
  clerkId: string;
  [key: string]: unknown;
};

export function ownedBookFilter(
  userId: string,
  additional: Record<string, unknown> = {},
): OwnedBookFilter {
  return { ...additional, clerkId: userId };
}

export function ownedSegmentFilter(
  userId: string,
  additional: Record<string, unknown> = {},
): OwnedBookFilter {
  return ownedBookFilter(userId, additional);
}
