/**
 * The private-message page's place in the address bar (#657): `#private` is the inbox, `#private/<id>` one
 * conversation in it. Kept out of App.tsx and PrivateMessages.tsx so both can share it without either file
 * exporting something that is not a component.
 *
 * Exactly these two shapes and nothing else. The worker viewer keeps its keys in hashes such as
 * `#private-view-key`, and a looser `startsWith('#private')` would swallow those into this page.
 */
export function isPrivateRoute(hash: string): boolean {
  return hash === '#private' || hash.startsWith('#private/')
}

/**
 * The conversation the address names, verbatim, or '' for the inbox. It is NOT validated here, and it never needs
 * to be: the inbox opens a conversation only if the server listed that id among the reader's own, and it sends no
 * request for any other id. So a typed, mangled or borrowed link can never ask the server anything.
 */
export function conversationFromHash(hash: string): string {
  return hash.startsWith('#private/') ? hash.slice('#private/'.length) : ''
}

export function hashForConversation(id: string): string {
  return id ? '#private/' + id : '#private'
}
