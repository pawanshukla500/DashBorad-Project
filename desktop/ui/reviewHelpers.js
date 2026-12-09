(() => {
  const helpers = {
    /**
     * Determines whether a status or progress message represents a success outcome.
     *
     * @param {string} message - Message string to evaluate.
     * @returns {boolean} True if message signifies successful completion.
     */
    isSuccessfulMessage(message) {
      return String(message).includes('✓') || /\b(?:success(?:ful(?:ly)?)?|completed|complete)\b/i.test(String(message));
    },

    /**
     * CSS class for a review row: amber for a flagged anomaly, otherwise the diff's change type
     * (green new rate, blue changed rate, red removed rate). Unchanged rows get no class.
     *
     * @param {object} row - Review row, with the diff's changeType when it has one.
     * @returns {string} Class name, or an empty string.
     */
    rowClass(row) {
      if (!row || typeof row !== 'object') return '';
      if (row.anomaly) return 'row-anomaly';
      if (row.changeType === 'ADDED') return 'hl-added';
      if (row.changeType === 'MODIFIED') return 'hl-changed';
      if (row.changeType === 'REMOVED') return 'hl-removed';
      return '';
    },

    /**
     * Evaluates whether a detected rate card change should be rendered as an explicit detail row
     * in the review table.
     *
     * @param {object} change - Detected change object.
     * @returns {boolean} True if detail row should be rendered.
     */
    shouldRenderChangeDetail(change) {
      if (!change || typeof change !== 'object') return false;
      // All flagged anomalies and removed fees must always be rendered
      if (change.anomaly) return true;
      if (change.changeType === 'REMOVED') return true;
      // FBF Pick & Pack changes and fees must be rendered
      if (change.table === 'rc_pick_pack' || change.type === 'pick_pack') return true;
      // If a change has no slab or explicit summary, render it
      if (!change.slab) return true;
      // Modified commission/fixed slabs without anomaly are already rendered on their parent card rows
      if (change.changeType === 'MODIFIED' && (change.table === 'rc_commission' || change.type === 'commission')) {
        return false;
      }
      return true;
    }
  };
  if (typeof window !== 'undefined') window.rateCardReviewHelpers = helpers;
})();
