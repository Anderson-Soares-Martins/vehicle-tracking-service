CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE vehicle_positions (
  vehicle_id text NOT NULL,
  recorded_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  location geography(Point, 4326) NOT NULL,
  speed_kmh double precision NOT NULL,
  heading double precision NOT NULL,
  CONSTRAINT pk_vehicle_positions PRIMARY KEY (vehicle_id, recorded_at)
);
