export const formatMoney = (amountInSmallestUnit, currency = 'INR') => {
  const symbol = currency === 'USD' ? '$' : '₹';
  const major = (Number(amountInSmallestUnit || 0) / 100).toFixed(2);
  return `${symbol}${major} (${amountInSmallestUnit} ${currency === 'USD' ? 'cents' : 'paise'})`;
};

export const formatDate = (value) => {
  if (!value) return '—';
  return new Date(value).toLocaleString();
};
