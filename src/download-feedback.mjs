const SUPPORT_EMAIL = 'khizersj@gmail.com';

export function createDownloadFeedback(container) {
  container.innerHTML = `
    <fieldset class="download-rating" hidden>
      <legend>How was your download?</legend>
      <div class="download-stars" aria-label="Rate your download"></div>
    </fieldset>
    <p class="download-review-status" role="status" hidden></p>
    <p class="download-email" hidden><a>Email feedback</a></p>`;

  const rating = container.querySelector('fieldset');
  const stars = container.querySelector('.download-stars');
  const status = container.querySelector('[role="status"]');
  const email = container.querySelector('.download-email');
  const emailLink = email.querySelector('a');
  let session = 0;

  function offerEmail(context) {
    const body = `What happened?\n\n\nPage: ${location.origin}${location.pathname}\nStep: ${context}\nDevice/browser (optional): `;
    emailLink.href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent('FB Video Saver feedback')}&body=${encodeURIComponent(body)}`;
    email.hidden = false;
  }

  for (let value = 1; value <= 5; value += 1) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '★';
    button.setAttribute('aria-label', `Rate ${value} out of 5 stars`);
    button.addEventListener('click', async () => {
      const currentSession = session;
      rating.disabled = true;
      status.hidden = false;
      status.textContent = 'Saving your rating…';
      try {
        const response = await fetch(`/api/analytics/review_star_${value}`, {
          method: 'POST', credentials: 'omit', keepalive: true,
        });
        if (!response.ok) throw new Error('Rating unavailable');
        if (currentSession === session) status.textContent = `Thanks for rating your download ${value} out of 5.`;
      } catch {
        if (currentSession !== session) return;
        status.textContent = 'Could not save your rating. Please try again.';
        rating.disabled = false;
      }
    });
    stars.append(button);
  }

  return {
    reset() {
      session += 1;
      rating.hidden = true;
      rating.disabled = false;
      status.hidden = true;
      email.hidden = true;
    },
    showRating() {
      rating.hidden = false;
      offerEmail('Download video');
    },
    reportIssue: offerEmail,
  };
}
