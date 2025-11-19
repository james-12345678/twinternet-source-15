export const followUpEventBus = new EventTarget();
export type FollowUpEventDetail = {
  userId: string;
  biographyMilestoneId?: string | null;
  aiQuestion: string;
  raw?: any;
};

export const dispatchFollowUp = (detail: FollowUpEventDetail) => {
  try {
    const ev = new CustomEvent('followUpQuestion', { detail });
    followUpEventBus.dispatchEvent(ev);
  } catch (e) {
    console.warn('dispatchFollowUp failed', e);
  }
};
