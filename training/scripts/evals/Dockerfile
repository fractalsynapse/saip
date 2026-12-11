# SAIP evals worker (#406): runs lm-evaluation-harness and Inspect AI for the benchmark suite.
# Separate from the axolotl worker on purpose — training images stay lean, and eval packages
# (which pull torch-free openai/inspect deps) upgrade on their own cadence.
FROM python:3.11-slim
RUN pip install --no-cache-dir lm-eval inspect-ai
COPY saip-lm-eval.py saip-inspect-eval.py /usr/local/bin/
RUN chmod 755 /usr/local/bin/saip-lm-eval.py /usr/local/bin/saip-inspect-eval.py
CMD ["sleep", "infinity"]
