/**
 * The recording whose quick notes a completion Message shows. It lives apart
 * from the card so Room projection can refresh the notes without loading the
 * card on the initial JavaScript graph.
 */
export function captureQuickNotesQueryKey(captureId: string) {
  return ["teamhub", "voice-capture", captureId, "quick-notes"] as const;
}
