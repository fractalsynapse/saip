# SAIP evals worker (#406): runs lm-evaluation-harness and Inspect AI for the benchmark suite.
# Separate from the axolotl worker on purpose — training images stay lean, and eval packages
# (which pull torch-free openai/inspect deps) upgrade on their own cadence.
FROM python:3.11-slim
# Pinned: the live suite run proved provider scripts code against concrete APIs (lm-eval 0.4.13
# renamed OpenaiChatCompletionsLM → OpenAIChatCompletion and evaluate() dropped task_manager).
# Bumps are deliberate: change the pin, re-verify the scripts, rebuild.
# optuna pinned with the eval packages for the same reason: saip-optuna.py codes against its
# ask/tell API and the study format lives in a persisted SQLite file — a silent major-version
# change there would corrupt a running search history.
RUN pip install --no-cache-dir lm-eval==0.4.13 inspect-ai==0.3.297 openai optuna==5.1.0
COPY saip-lm-eval.py saip-inspect-eval.py saip-optuna.py /usr/local/bin/
RUN chmod 755 /usr/local/bin/saip-lm-eval.py /usr/local/bin/saip-inspect-eval.py /usr/local/bin/saip-optuna.py
CMD ["sleep", "infinity"]
