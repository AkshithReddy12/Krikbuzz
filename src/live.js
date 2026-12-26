// What happens after each ball is stored. `status` says if it ended the innings or the match.
export const afterBall = ({ wake, comment, summarize, tidy }) => (ball, status) => {
  wake(ball.match_id);
  comment(ball); // not awaited: the match never waits for AI
  if (status === 'innings' || status === 'match') summarize(ball);
  if (status === 'match') tidy(ball.match_id);
};
