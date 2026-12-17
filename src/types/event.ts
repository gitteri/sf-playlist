export interface CitySparkEventsRequest {
  ppid: number;
  start: string;
  end: string | null;
  labels: string[];
  pick: boolean;
  tps: unknown;
  sparks: boolean;
  sort: string;
  category: number[];
  distance: number;
  lat: number;
  lng: number;
  search: string;
  skip: number;
  defFilter: string;
}

export interface CitySparkEventsResponse {
  Value: CitySparkEvent[];
  Possible: number;
  ErrorMessage: string | null;
  Success: boolean;
  UserOkErrorMsg: boolean;
}

export interface CitySparkLink {
  name: string;
  url: string;
  sId: number;
  revP: number;
  ourTix: boolean;
  type: number;
}

export interface CitySparkImage {
  id: number;
  url: string;
}

export interface CitySparkEvent {
  PId: number;
  Id: string;
  Name: string;
  Summary: string | null;
  Description: string | null;
  Short: string | null;
  Venue: string | null;
  VenuePhone: string | null;
  CityState: string | null;
  Address: string | null;
  Zip: string | null;
  Distance: number;
  /** Local Santa Fe time formatted with a trailing Z (do not treat as UTC). */
  DateStart: string;
  DateEnd: string | null;
  Date: string;
  /** True UTC ISO timestamp for the event start. */
  StartUTC: string | null;
  EndUTC: string | null;
  StartLocal: string | null;
  EndLocal: string | null;
  AllDay: boolean;
  HasTime: boolean;
  Tags: number[];
  Labels: string[];
  Price: number | null;
  PriceHigh: number | null;
  PriceText: string | null;
  Free: boolean;
  SmallImg: string | null;
  MediumImg: string | null;
  LargeImg: string | null;
  Images: CitySparkImage[] | null;
  Links: CitySparkLink[] | null;
  TicketUrl: string | null;
  PrimaryUrl: string | null;
  IsTicketed: boolean;
  longitude: number | null;
  latitude: number | null;
  isVirtual: boolean;
  featured: boolean;
  Picked: boolean;
}
