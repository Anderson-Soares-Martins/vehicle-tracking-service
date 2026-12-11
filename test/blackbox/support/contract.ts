export interface IncomingPosition {
  lat: number;
  lng: number;
  speedKmh: number;
  heading: number;
  recordedAt: string;
}

export type RejectionReason =
  | 'lat_out_of_range'
  | 'lng_out_of_range'
  | 'speed_out_of_range'
  | 'heading_out_of_range'
  | 'recorded_at_invalid'
  | 'recorded_at_in_future'
  | 'recorded_at_too_old';

export interface IngestResult {
  accepted: number;
  duplicates: number;
  rejected: { index: number; reason: RejectionReason }[];
}

export interface VehicleState extends IncomingPosition {
  vehicleId: string;
  fleetId: string;
  online: boolean;
  lastSeenAt: string;
}

export interface HistoryPage {
  vehicleId: string;
  items: IncomingPosition[];
  nextCursor: string | null;
}

export interface FleetPositions {
  fleetId: string;
  vehicles: VehicleState[];
}

export interface ErrorBody {
  error: { code: string; message: string };
}

export interface SnapshotMessage {
  type: 'snapshot';
  fleetIds: string[];
  vehicles: VehicleState[];
}

export interface PositionMessage extends IncomingPosition {
  type: 'position';
  vehicleId: string;
  fleetId: string;
}

export interface VehicleOfflineMessage {
  type: 'vehicle_offline';
  vehicleId: string;
  fleetId: string;
  lastSeenAt: string;
}

export interface VehicleOnlineMessage {
  type: 'vehicle_online';
  vehicleId: string;
  fleetId: string;
  lastSeenAt: string;
}

export interface UnsubscribedMessage {
  type: 'unsubscribed';
  fleetIds: string[];
}

export interface ErrorMessage {
  type: 'error';
  code: 'fleet_forbidden' | 'invalid_message';
  message: string;
  fleetIds?: string[];
}

export type ServerMessage =
  | SnapshotMessage
  | PositionMessage
  | VehicleOfflineMessage
  | VehicleOnlineMessage
  | UnsubscribedMessage
  | ErrorMessage;

export type ServerMessageType = ServerMessage['type'];

export type MessageOfType<K extends ServerMessageType> = Extract<ServerMessage, { type: K }>;
