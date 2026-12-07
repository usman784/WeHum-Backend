import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { CurrentUser, RateLimit, type AppUser } from '../../common/auth';
import { Zod } from '../../common/zod';
import { IdParam } from '../admin/dto';
import { flavorOf } from './access';
import { BugReportsService, CreateDto, type CreateInput } from './bug-reports.service';

const UploadsDto = z.object({ files: z.array(z.object({ contentType: z.enum(['image/png', 'image/jpeg']) }).strict()).min(1).max(6) }).strict();

/** In-app feedback from testers: problem reports and feature suggestions (bug-reporting spec §3.3). */
@ApiTags('Feedback')
@ApiBearerAuth()
@Controller('v1/bug-reports')
export class BugReportsController {
  constructor(private readonly reports: BugReportsService) {}

  @RateLimit('bugreport-upload', 30, 3600) @Post('uploads')
  uploads(@CurrentUser() u: AppUser, @Headers('x-app-flavor') flavor: string | undefined, @Body(new Zod(UploadsDto)) b: z.infer<typeof UploadsDto>) {
    return this.reports.uploads(u.id, flavorOf(flavor), b.files).then((items) => ({ items }));
  }

  @RateLimit('bugreport', 10, 3600) @Post()
  create(@CurrentUser() u: AppUser, @Headers('x-app-flavor') flavor: string | undefined, @Body(new Zod(CreateDto)) b: CreateInput) {
    return this.reports.create(u.id, flavorOf(flavor), b);
  }

  @Get('mine')
  mine(@CurrentUser() u: AppUser) { return this.reports.listMine(u.id); }

  @Get('mine/:id')
  one(@CurrentUser() u: AppUser, @Param('id', new Zod(IdParam)) id: string) { return this.reports.mine(u.id, id); }
}
