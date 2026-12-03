import { createElement } from 'react';
import { useParams } from 'react-router-dom';
import { TerminalPage } from './TerminalPage';

/** Mount under both /terminal and /sessions/:sessionId/terminal. */
export function TerminalFeatureEntry() {
  const { sessionId } = useParams<'sessionId'>();
  return createElement(TerminalPage, { sessionId });
}
