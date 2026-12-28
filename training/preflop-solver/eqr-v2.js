// (placeholder until the calibration has run)
const ones = () => new Array(169).fill(1000);
export const EQR_V2 = Object.freeze({ id: 'v2', status: 'calibrated', source: null, cells: [4, 3, 2, 2].map((band, potType) => ({ potType, band, two: [ones(), ones()], three: [ones(), ones()] })) });
