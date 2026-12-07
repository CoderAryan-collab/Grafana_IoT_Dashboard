// Plausible value range per sensor, copied from ml_service/config.json (sensor_ranges).
// They are the 0.1st to 99.9th percentiles of the NASA training data plus 10% padding, so they are only
// a starting point. Check them against the real sensor data sheets for a real factory.
export const SENSOR_RANGES: Record<string, { min: number; max: number }> = {
  s2: { min: 641.096095, max: 644.540755 },
  s3: { min: 1570.705725, max: 1613.837025 },
  s4: { min: 1384.042665, max: 1441.2752850000002 },
  s7: { min: 550.104465, max: 555.968685 },
  s8: { min: 2387.892465, max: 2388.380685 },
  s9: { min: 9013.165079999999, max: 9230.902320000003 },
  s11: { min: 46.832314999999994, max: 48.48453500000002 },
  s12: { min: 518.7314650000001, max: 523.431685 },
  s13: { min: 2387.888, max: 2388.392 },
  s14: { min: 8092.286065000001, max: 8287.011085 },
  s15: { min: 8.328878499999998, max: 8.579984500000002 },
  s17: { min: 388.1, max: 398.9 },
  s20: { min: 38.138000000000005, max: 39.361999999999995 },
  s21: { min: 22.89198785, max: 23.614713650000002 },
};
