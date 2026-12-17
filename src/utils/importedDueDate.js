/** Due date the Excel import gives to the regular quota `number`: that many months after the start, on the payment day. */
export const importedDueDate = (startDate, paymentDay, number) => {
  const dueDate = new Date(startDate);
  dueDate.setMonth(dueDate.getMonth() + (number - 1));
  if (paymentDay && paymentDay >= 1 && paymentDay <= 31) dueDate.setDate(paymentDay);
  return dueDate;
};
