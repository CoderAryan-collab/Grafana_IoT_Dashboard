# ForeSight Model Handover

## Files
- scoring.py: live scoring functions
- rul_model.joblib: trained RUL model
- anomaly_model.joblib: trained Isolation Forest model
- config.json: kept sensors, feature columns, ranges and status limits
- requirements.txt: exact Python package versions
- demo_engines.csv: 15 engines held aside for demonstration
- sample_input.json: example sensor message
- sample_output.json: example score response
- results.md: model performance and limitations

## Input
Call score(message) with:
- machine_id
- cycle
- timestamp
- sensors: every sensor listed in config.json under kept_sensors

## Behaviour
- The first 29 readings for a machine return status "calibrating"
  and no RUL.
- From the 30th reading onward, score() returns RUL, anomaly,
  status and the top three sensor drift values.
- Readings must arrive in increasing cycle order.
- Call reset(machine_id) to clear a machine's history.
- Call rank(results) to sort results by status and configured
  criticality multiplied by downtime cost.

## Gateway responsibility
Before calling score(), the gateway should check for missing,
frozen and implausible sensor readings. If a sensor check fails,
show "check sensor" and do not treat the machine as healthy.

## Pending team input
Add the real machine criticality and downtime cost values supplied
by Arushi to config.json before using cost-based priority ranking.
