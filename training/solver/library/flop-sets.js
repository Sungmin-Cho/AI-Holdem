// The flops the library solves (#577), with how much of all 22,100 each stands for, in millionths. Made by
// `node tools/solver-library.js flop-sets` from the rule in flop-pick.js; not edited by hand. A set never changes: other flops
// or weights are another set, with another name ('fs2-...'). The flops of a set are the first of the next one, in the order they
// were picked; the weights of each set are its own.
const freeze = (sets) => { for (const set of Object.values(sets)) { set.forEach(Object.freeze); Object.freeze(set); } return Object.freeze(sets); };
export const FLOP_SETS = freeze({
  'fs1-25': [
    ['Jc8c4d', 42591], ['9c7d3h', 61367], ['AcQdTc', 41131], ['Kc4d4h', 29137], ['Qc5d2d', 35853], ['AcTd5h', 56912],
    ['JcJd7c', 36142], ['KcTd5c', 48734], ['6c4d3c', 34085], ['Qc7c5c', 38348], ['KcJd6h', 51205], ['Ac8d4d', 44587],
    ['7c7d5h', 38136], ['Jc8d7h', 42292], ['8c6d3d', 50467], ['Qc4d2h', 34168], ['Tc5c5d', 38091], ['QcJc7d', 33975],
    ['Tc9d8d', 28443], ['Kc5c2d', 40843], ['AcAd8h', 27435], ['6c4d3h', 32623], ['Tc8d3c', 43240], ['AcQc3d', 37175],
    ['QcTd4h', 33020],
  ],
  'fs1-49': [
    ['Jc8c4d', 27823], ['9c7d3h', 32966], ['AcQdTc', 21082], ['Kc4d4h', 13651], ['Qc5d2d', 18738], ['AcTd5h', 31981],
    ['JcJd7c', 19273], ['KcTd5c', 26304], ['6c4d3c', 18829], ['Qc7c5c', 13371], ['KcJd6h', 30016], ['Ac8d4d', 25300],
    ['7c7d5h', 20495], ['Jc8d7h', 24658], ['8c6d3d', 23324], ['Qc4d2h', 16843], ['Tc5c5d', 21991], ['QcJc7d', 19578],
    ['Tc9d8d', 13151], ['Kc5c2d', 22801], ['AcAd8h', 15526], ['6c4d3h', 20919], ['Tc8d3c', 25099], ['AcQc3d', 24173],
    ['QcTd4h', 27607], ['KcJc9c', 12607], ['Kc6d3h', 24551], ['9c4c3d', 22442], ['KcTd8d', 20273], ['Ac5d3h', 19183],
    ['5c5d3c', 16738], ['Jc9d9h', 20080], ['Ac6d5c', 17778], ['AcKd9h', 19746], ['QcTd3d', 19538], ['8c6c2c', 14988],
    ['Tc4d3h', 25233], ['9c8c6d', 17456], ['AcJcJd', 12887], ['Qc7d5c', 21390], ['KcJd2d', 18672], ['Jc9d3h', 24805],
    ['6c2d2h', 15526], ['Tc7d6d', 20887], ['AcTc4c', 13169], ['QcJdTh', 13232], ['AcTc8d', 18385], ['9c5d2c', 21328],
    ['KcKd3c', 13607],
  ],
  'fs1-95': [
    ['Jc8c4d', 14605], ['9c7d3h', 20380], ['AcQdTc', 9579], ['Kc4d4h', 7311], ['Qc5d2d', 10348], ['AcTd5h', 19077],
    ['JcJd7c', 11308], ['KcTd5c', 12785], ['6c4d3c', 8552], ['Qc7c5c', 7204], ['KcJd6h', 15368], ['Ac8d4d', 13846],
    ['7c7d5h', 11401], ['Jc8d7h', 12974], ['8c6d3d', 12332], ['Qc4d2h', 9793], ['Tc5c5d', 11314], ['QcJc7d', 9205],
    ['Tc9d8d', 8104], ['Kc5c2d', 8674], ['AcAd8h', 8134], ['6c4d3h', 12125], ['Tc8d3c', 13424], ['AcQc3d', 11182],
    ['QcTd4h', 15261], ['KcJc9c', 5947], ['Kc6d3h', 15231], ['9c4c3d', 14260], ['KcTd8d', 10405], ['Ac5d3h', 9649],
    ['5c5d3c', 8608], ['Jc9d9h', 10345], ['Ac6d5c', 8897], ['AcKd9h', 11284], ['QcTd3d', 8807], ['8c6c2c', 9117],
    ['Tc4d3h', 20172], ['9c8c6d', 9795], ['AcJcJd', 6713], ['Qc7d5c', 10602], ['KcJd2d', 8715], ['Jc9d3h', 17874],
    ['6c2d2h', 11137], ['Tc7d6d', 9865], ['AcTc4c', 9262], ['QcJdTh', 6206], ['AcTc8d', 11250], ['9c5d2c', 12081],
    ['KcKd3c', 7042], ['QcQd4h', 7942], ['KcQc9d', 9444], ['AcTd3c', 10380], ['Jc6d3d', 13665], ['7c5d2h', 14202],
    ['Ac4c2d', 9115], ['AcKd7d', 12707], ['Qc8d7h', 10552], ['Kc8c5d', 10211], ['JcTd6c', 9481], ['8c7d5h', 12271],
    ['6c5c2d', 8791], ['KcTd2h', 12483], ['6c3c3d', 10141], ['Ac7d4h', 13883], ['KcKdJh', 8321], ['Kc5d3c', 9879],
    ['Qc8c8d', 8257], ['AcKd2h', 11513], ['Tc5d5h', 10728], ['Qc8c3d', 11077], ['Kc9d8h', 10183], ['QcJd9c', 8305],
    ['Tc9d4d', 11813], ['8c7c6c', 4797], ['Jc7d5h', 14549], ['9c9d3c', 9197], ['Jc4d3c', 11776], ['AcQdJh', 9099],
    ['Kc7c3c', 6601], ['9c7c4d', 11686], ['Ac3c3d', 6214], ['TcTd4h', 9895], ['6c3d2d', 8320], ['Qc7d3h', 11232],
    ['AcJd7c', 10614], ['Kc8d4d', 10173], ['AcAd8c', 6357], ['KcQdTh', 7091], ['QcJd3c', 8685], ['Qc8d7d', 9014],
    ['Jc9c5c', 8567], ['9c7d5c', 9381], ['KcQc4d', 8775], ['Ac8c3d', 8964], ['6c5d4d', 6119],
  ],
});
