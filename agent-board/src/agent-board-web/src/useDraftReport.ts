import { useLayoutEffect, useRef } from 'react'

/** Publish pending work before the next browser navigation can unmount its editor. */
export function useDraftReport(pending: boolean, onDirty?: (pending: boolean) => void) {
  const report = useRef(onDirty)
  report.current = onDirty
  useLayoutEffect(() => { report.current?.(pending) }, [pending])
  useLayoutEffect(() => () => report.current?.(false), [])
}
