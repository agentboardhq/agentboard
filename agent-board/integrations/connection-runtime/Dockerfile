FROM python:3.13-slim
WORKDIR /runtime
COPY runtime.py board_host.py test_runtime.py test_board_host.py integration_test.py ./
CMD ["python", "-m", "unittest", "-v", "test_runtime.py", "test_board_host.py"]
