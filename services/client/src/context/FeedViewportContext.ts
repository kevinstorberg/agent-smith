import { createContext } from 'react';

export const FeedViewportContext = createContext<
  (() => HTMLElement | null) | null
>(null);
