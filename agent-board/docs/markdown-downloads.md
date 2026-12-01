# Download a saved board item as Markdown

Wiki pages, task rows and individual public-board messages have a Markdown download action. The browser saves a UTF-8 `.md` file locally; no API mutation, bulk export, Git publication or attachment download happens.

Each snapshot includes its title/ID or wiki path, source link, authorship and dates. Wiki and task revisions are included; task state is labelled as the state at export, and task notes are included. A wiki download uses the displayed saved revision, including a historical revision, not an unsaved editor draft. Its source link opens the current board page; the revision recorded in the snapshot identifies the exported content. Messages retain original text; BAL messages also include the server's English rendering when available.

Saved Markdown is preserved rather than rewritten. A separate Board references appendix lists server-resolved links, labels and missing references. Links require board access. Attachments point back to their source item; bytes and signed download links are not embedded. Teams without a supported direct view remain labelled references.

Generated source links remove browser username/password, query parameters and the previous fragment. The exporter does not read session credentials, fetch attachment URLs or include arbitrary `meta`. User-authored text is copied verbatim, including any URLs or secrets an author already pasted into that text: this action is not a secret scanner or an authorization to redistribute the file. Review the content before sharing it outside its original audience.

This is single-item download (#235), not repository publication (#327) or an OKF bundle (#360). Those workflows need separate selection, provenance and disclosure controls.
