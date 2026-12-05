export type FwSubTab = 'existing' | 'first' | 'radio' | 'basestation' | 'devicetype';

export interface FirmwareRoute {
  subTab: FwSubTab;
  boardId?: number;
}

const subTabs: readonly string[] = ['existing', 'first', 'radio', 'basestation', 'devicetype'];

export function parseFirmwareRoute(page: string): FirmwareRoute | undefined {
  const [name, sub, board] = page.split(':');
  if (name !== 'firmware' || !subTabs.includes(sub)) return undefined;
  const boardId = board !== undefined && /^\d{1,3}$/.test(board) ? Number(board) : undefined;
  return { subTab: sub as FwSubTab, boardId };
}

export function firmwareGuideStep(sub: Exclude<FwSubTab, 'devicetype'>) {
  return sub === 'radio' || sub === 'basestation' ? 'radio' : 'dongle';
}
