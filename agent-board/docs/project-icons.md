# Project icons

Projects use boring-avatars 2.0.4 `bauhaus`, clipped to a hexagon. Abstract blocks do not suggest an agent face; the silhouette differs from rounded-square agents and circular humans. The immutable project ID alone seeds the drawing. Selection remains the checkmark and selected row styling.

Project IDs seed the icon and color family deterministically. Different IDs can produce distinct drawings even when their initials match. Generated art is not guaranteed to be collision-free; the visible project name remains the identity.

Icons appear in the project picker trigger and project menu, where readers compare and choose identities. The All projects aggregate gets a neutral layers symbol. Search context, reference previews, task/wiki metadata and project names in prose remain text: repeated decoration there would compete with the content instead of helping a choice. Creation form labels describe inputs, not an existing identity.

The wrapper is aria-hidden, emits no title and contains local SVG only. The visible project name remains the accessible label. CSS does not tint icons based on selection or state.
