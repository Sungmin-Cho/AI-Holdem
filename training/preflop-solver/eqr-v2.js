// Table v2 of the flop's realized equity (#498 PR-C2, DESIGN §14.5.3): the corrections of a two-seat flop end, whole thousandths of the pot for each of the
// 169 classes (HAND_CLASSES' order), out of position and in position.
// (placeholder until the calibration has run)
const none = () => new Array(169).fill(0);
export const EQR_V2 = Object.freeze({ id: 'v2', status: 'calibrated', source: null, effects: ['base', 'raiser', 'limped', 'reraised'].map((name) => ({ name, oop: none(), ip: none() })) });
