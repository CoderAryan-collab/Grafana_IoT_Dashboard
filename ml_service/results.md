# ForeSight Model Results

## Dataset
- Dataset: NASA C-MAPSS FD001
- RUL model training engines: 70
- Separate tuning engines: 15
- Demonstration engines kept aside: 15
- Final test engines evaluated: 100

## Sensor selection
- Kept sensors: s2, s3, s4, s7, s8, s9, s11, s12, s13, s14, s15, s17, s20, s21
- Dropped sensors: s1, s5, s6, s10, s16, s18, s19
- Near-constant standard deviation threshold: 0.01

## RUL model
- Algorithm: RandomForestRegressor
- Selected settings: {'n_estimators': 150, 'max_depth': 20, 'min_samples_leaf': 2}
- Final test MAE: 9.03 cycles
- Final test RMSE: 12.64 cycles
- RUL values were capped at 125 cycles for training labels
  and final test evaluation.

## Anomaly model
- Algorithm: IsolationForest
- Healthy reference assumption: first 30 percent of each training
  engine's life
- Contamination setting: auto
- The dataset does not provide row-by-row anomaly ground truth,
  so the flagged percentage is not an anomaly accuracy score.

## Status rules
- Red: fewer than 20 cycles remaining
- Amber: 20 to 50 cycles remaining
- Green: more than 50 cycles remaining
- An anomaly changes green to amber.

## Known limitations
1. FD001 is simulated engine data with one operating condition
   and one failure mode. It does not prove accuracy on factory machines.
2. Each factory needs a model validated with its own machine data.
3. Sensor drift is a comparison with the first 30 readings and is
   not proof of a specific component failure.
4. Sensor ranges are starting references derived from training data
   and must be checked against real sensor specifications.
5. Machine criticality and downtime cost values are pending from
   Arushi and must be added to config.json.
6. The status limits are starting rules and should be checked using
   validation results and technician feedback.
7. The gateway must check missing, frozen and implausible sensor
   readings before calling score().
