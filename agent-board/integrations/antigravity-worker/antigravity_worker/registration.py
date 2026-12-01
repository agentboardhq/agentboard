"""Explicit host registration; no model imports, account access or activation."""


def register():
    import harnesses
    harnesses.register('antigravity', home_field='codex_home',
        module='antigravity_worker.runner', factory='AntigravityRunner',
        capabilities=('task_scheduler', 'board_stop'))
    # The reviewed provisioning host supplies the runtime and approval guard via
    # runner_factory. A bare registry entry is not permission to dispatch a child.
