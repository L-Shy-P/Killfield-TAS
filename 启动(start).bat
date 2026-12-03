@echo off
pushd "%~dp0"
if exist "runtime\python.exe" (
  "runtime\python.exe" -B -u launch.py %*
) else (
  python -B -u launch.py %*
)
popd
pause
