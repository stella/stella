// parser-output-unchanged: The new allowlists select events for an opt-in scope without changing the existing event sets.
/**
 * Event types of an insolvency court's own decisions (krajský soud, Městský
 * soud v Praze) for the broad `appellate-and-insolvency-court` scope.
 *
 * Derived from the register's event code list
 * (https://isir.justice.cz/isir/help/Cis_udalosti.xls, version of
 * 2025-11-20): every event whose description opens with "Usnesení",
 * "Rozsudek", "Rozhodnutí", "Platební rozkaz", "Směnečný platební rozkaz",
 * "Doplňující rozsudek", "Doplňující usnesení" or "PO-usnesení", except the
 * calls to act ("výzva") and the high and supreme courts' decision events.
 * Codes the list marks as no longer used stay: older actions carry them.
 */
export const CZ_ISIR_INSOLVENCY_COURT_DECISION_EVENTS: ReadonlySet<number> =
  new Set([
    66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84,
    85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102,
    103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117,
    118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132,
    133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147,
    148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162,
    163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177,
    178, 179, 180, 181, 183, 190, 244, 245, 246, 247, 248, 249, 250, 251, 252,
    253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 264, 265, 266, 267,
    268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281, 282,
    283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297,
    298, 299, 300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312,
    313, 314, 315, 316, 317, 318, 319, 320, 321, 322, 323, 324, 325, 326, 327,
    328, 362, 364, 379, 383, 384, 385, 394, 395, 396, 397, 398, 399, 400, 401,
    403, 455, 456, 457, 458, 459, 460, 461, 462, 463, 464, 465, 466, 467, 468,
    469, 470, 471, 472, 473, 474, 475, 476, 477, 478, 479, 502, 503, 504, 505,
    506, 507, 518, 520, 521, 522, 528, 535, 536, 537, 539, 540, 541, 542, 543,
    547, 550, 552, 553, 555, 557, 558, 559, 560, 572, 573, 574, 575, 584, 586,
    591, 592, 593, 594, 595, 596, 602, 603, 604, 605, 610, 611, 613, 614, 619,
    621, 624, 630, 632, 634, 635, 639, 640, 648, 649, 650, 651, 652, 653, 654,
    678, 689, 701, 702, 703, 727, 728, 729, 730, 732, 733, 734, 735, 736, 737,
    738, 739, 740, 741, 743, 744, 745, 746, 747, 748, 749, 756, 757, 758, 759,
    760, 761, 762, 763, 764, 766, 767, 768, 769, 770, 771, 772, 773, 775, 776,
    777, 778, 779, 780, 781, 782, 783, 784, 786, 787, 788, 789, 790, 791, 792,
    793, 794, 795, 798, 799, 800, 801, 802, 803, 804, 805, 807, 808, 809, 810,
    811, 812, 813, 814, 816, 925, 936, 996, 997, 999, 1000, 1002, 1004, 1005,
    1006, 1029, 1033, 1034, 1035, 1038, 1040, 1041, 1042, 1043, 1047, 1049,
    1050, 1051, 1052, 1065, 1066, 1067, 1068, 1069, 1075, 1079, 1084, 1090,
    1091, 1092, 1097,
  ]);

/** Substantive orders in the insolvency file, from the same ISIR catalogue. */
export const CZ_ISIR_SUBSTANTIVE_INS_EVENTS: ReadonlySet<number> = new Set([
  // Moratorium, including decisions on extending or ending it.
  67, 68, 69, 70, 71, 547, 550, 557, 558, 559, 604,
  // Insolvency petition, finding of insolvency, and choice of proceeding.
  72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 602, 603,
  // Bankruptcy and realisation of the estate.
  93, 94, 95, 97, 98, 134, 535, 536, 1033,
  // Reorganisation and its plan.
  99, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 630, 632,
  // Debt relief, its terms, completion, discharge, or termination.
  167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181,
  575, 605, 619, 1034, 1049, 1050, 1051, 1052, 1065, 1066, 1067, 1068, 1069,
  1091,
  // Claims, priority, review, final report, and distribution of proceeds.
  124, 125, 126, 127, 128, 132, 147, 148, 149, 218, 456, 457, 462, 466, 469,
  472, 537, 543, 584, 592, 593, 594, 595, 635, 1038, 1043, 1084, 1090, 1097,
]);

/** Judgments and orders disposing of a claim or dispute in oddíl C (ICm). */
export const CZ_ISIR_SUBSTANTIVE_ICM_EVENTS: ReadonlySet<number> = new Set([
  // Judgments, including supplemental, partial and interim judgments.
  183, 678, 702, 703, 753, 838,
  // Dismissal, termination, settlement, and specifically coded dispute rulings.
  100, 101, 102, 103, 104, 133, 135, 136, 542, 586, 591, 639, 640, 762, 763,
  782, 783, 1092,
]);
