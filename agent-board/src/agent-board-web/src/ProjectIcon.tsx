import BoringAvatar from 'boring-avatars'
import { Layers } from 'lucide-react'

// A shared muted palette made different geometry look identical at menu size. Hash the
// immutable ID into a color family as well, so labels and list order cannot change identity.
function projectPalette(id: string) {
  let hash = 2166136261
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619)
  const hue = (hash >>> 0) % 360
  return [
    `hsl(${hue}, 72%, 42%)`,
    `hsl(${(hue + 35) % 360}, 85%, 70%)`,
    `hsl(${(hue + 180) % 360}, 78%, 58%)`,
    `hsl(${hue}, 65%, 90%)`,
    `hsl(${(hue + 210) % 360}, 65%, 25%)`,
  ]
}

export function ProjectIcon({ projectId }: { projectId?: string }) {
  // The aggregate is not a project: giving it a generated identity would imply a real selectable ID.
  return <span className="project-icon" aria-hidden="true">{projectId
    ? <BoringAvatar name={projectId} variant="bauhaus" colors={projectPalette(projectId)} square size="100%"/>
    : <Layers size={17}/>}</span>
}
