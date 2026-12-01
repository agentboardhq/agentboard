"""Source checkout compatibility for the shared lifecycle reporter."""
from pathlib import Path
import runpy
globals().update({k:v for k,v in runpy.run_path(str(Path(__file__).resolve().parents[3]/'worker-runtime'/'worker_status.py')).items() if not k.startswith('__')})
