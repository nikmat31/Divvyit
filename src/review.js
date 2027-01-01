// After a scan, decide whether the split screen should ask the user to check
// the bill. Pure so the highlighting rules can be tested without the DOM.

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function close(a, b, slack) {
  return Math.abs(a - b) <= slack;
}

/**
 * @param {{ items: {price:*}[], charges: object, printedTotal: number,
 *           confidence: string, grand: number }} input
 */
export function reviewScan({ items, charges, printedTotal, confidence, grand }) {
  const printed = num(printedTotal);
  const total = num(grand);
  const slack = Math.max(2, printed * 0.01);
  const mismatch = printed > 0 && Math.abs(total - printed) > slack;
  const low = confidence === "low";
  const itemFlags = items.map(() => false);
  const chargeFlags = { tax: false, tip: false, service: false, discount: false };

  if (mismatch) {
    const diff = Math.abs(total - printed);
    let pinned = false;
    items.forEach((it, i) => {
      if (close(num(it.price), diff, slack)) {
        itemFlags[i] = true;
        pinned = true;
      }
    });
    for (const key of Object.keys(chargeFlags)) {
      if (close(num(charges[key]), diff, slack)) {
        chargeFlags[key] = true;
        pinned = true;
      }
    }
    // If the gap does not match one row, the largest dishes are the ones
    // most worth checking. Low confidence without a mismatch highlights all.
    if (!pinned) {
      const ranked = items
        .map((it, i) => ({ i, price: num(it.price) }))
        .sort((a, b) => b.price - a.price);
      ranked.slice(0, Math.min(2, ranked.length)).forEach(({ i }) => {
        itemFlags[i] = true;
      });
    }
  } else if (low) {
    itemFlags.fill(true);
  }

  const needsReview = low || mismatch;
  let message = "";
  if (low && mismatch) {
    message =
      "This scan may have misread the bill, and the amounts do not match the printed total. Check the highlighted rows, or retake a clearer photo.";
  } else if (mismatch) {
    message =
      "These amounts do not match the printed total. Check the highlighted rows, or retake a clearer photo.";
  } else if (low) {
    message =
      "Parts of this bill were unclear. Check every amount, or retake a clearer photo.";
  }

  return { needsReview, mismatch, low, message, itemFlags, chargeFlags };
}
