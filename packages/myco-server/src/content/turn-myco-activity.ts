import type { MycoActivity } from '@goondocks/myco-shared/myco-activity';

export interface TurnMycoActivity {
  calls: (MycoActivity & { ordinal: number })[];
  overflow: number;
}
