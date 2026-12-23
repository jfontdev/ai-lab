"""Identify the rollback target from the backend unit, independently of the development checkout."""
import re
from pathlib import Path


def previous_entrypoint(unit, root=Path('/home/jordi/ai-lab-experiments/releases')):
    """Support the original JS release and the compiled gateway layout."""
    bindings = re.findall(r'^BindReadOnlyPaths=(/[^:\s]+):/run/ai-lab-backend/(dist|server\.js)$', unit, re.M)
    if len(bindings) != 1 or len(re.findall(r'^Environment=HOST=\S+$', unit, re.M)) != 1:
        raise RuntimeError('Ambiguous previous backend unit')

    source, kind = bindings[0]
    mount = Path(source)
    entry = mount / 'server.js' if kind == 'dist' else mount
    if mount.name != kind or mount.parent.parent != root or entry.resolve() != entry or not entry.is_file():
        raise RuntimeError('Missing or unexpected previous release')

    return entry
