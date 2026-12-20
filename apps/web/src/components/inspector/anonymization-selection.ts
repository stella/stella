export const normalizeAnonymizationSelection = (text: string) => {
  const single = text.replace(/\s+/gu, " ").trim();
  return single.length >= 2 && single.length <= 200 ? single : null;
};
