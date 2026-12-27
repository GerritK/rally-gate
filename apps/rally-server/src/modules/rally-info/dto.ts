import { IsNotEmpty, IsOptional, IsString, Matches } from 'class-validator';

/**
 * No `id` — `RallyInfo` is a singleton pinned to `RALLY_INFO_ID` by the
 * service (one database = one event, see CLAUDE.md), so an id in the body
 * could only ever create a second, unreachable row.
 */
export class UpsertRallyInfoDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  /** The timetables take their day from it. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date?: string | null;

  @IsOptional()
  @IsString()
  location?: string;
}
