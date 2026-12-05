export type FwSubTab = 'existing' | 'first' | 'radio' | 'basestation' | 'devicetype';

export interface FirmwareRoute {
  subTab: FwSubTab;
  boardId?: number;
}

export interface DevicesActionRequest {
  id: number;
  kind: 'auto-update' | 'focus-usb';
  prefer?: 'dongle' | 'radio' | 'uf2' | 'basestation';
  targetDevice?: string;
  boardId?: number;
}

const subTabs: readonly string[] = ['existing', 'first', 'radio', 'basestation', 'devicetype'];

export function parseFirmwareRoute(page: string): FirmwareRoute | undefined {
  const [name, sub, board] = page.split(':');
  if (name !== 'firmware' || !subTabs.includes(sub)) return undefined;
  const boardId = board !== undefined && /^\d{1,3}$/.test(board) ? Number(board) : undefined;
  return { subTab: sub as FwSubTab, boardId };
}

export function isDevicesFirmwareRoute(route: FirmwareRoute): boolean {
  return route.subTab !== 'devicetype';
}

export function buildDevicesActionFromRoute(
  route: FirmwareRoute,
  id: number,
  targetDevice?: string,
): DevicesActionRequest | null {
  if (route.subTab === 'devicetype') return null;
  if (route.subTab === 'existing' || route.subTab === 'radio') {
    return {
      id,
      kind: 'auto-update',
      prefer: route.subTab === 'radio' ? 'radio' : 'dongle',
      targetDevice,
      boardId: route.boardId,
    };
  }
  return {
    id,
    kind: 'focus-usb',
    prefer: route.subTab === 'basestation' ? 'basestation' : 'uf2',
    targetDevice,
    boardId: route.boardId,
  };
}

export function firmwareGuideStep(sub: Exclude<FwSubTab, 'devicetype'>) {
  return sub === 'radio' || sub === 'basestation' ? 'radio' : 'dongle';
}
