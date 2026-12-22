import { BadRequestException, Body, Controller, Get, HttpCode, Post, Put, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { PricingLoweringService } from './pricing-lowering.service';
import { LoweringAtDto, LoweringPreviewDto, LoweringSaveDto } from './dto/pricing-lowering.dto';

/**
 * «Цены → Снижение цены». Every route answers 503 while ZODOMUS_PROMOTIONS_LOWERING_ENABLED=false.
 * Nothing here writes to Booking or Airbnb: the lowering runs by itself every hour (in «Только показывать» it only
 * fills the journal); a saved change runs at once only when it really sends.
 */
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('OWNER', 'MANAGER')
@Controller('pricing/lowering')
export class PricingLoweringController {
  constructor(private readonly lowering: PricingLoweringService) {}

  /** Settings, the plan of every pilot property (now, or at `day` + `hour` local), the journal. */
  @Get()
  async overview(@CurrentUser() user: JwtPayload, @Query() q: LoweringAtDto) {
    if ((q.day == null) !== (q.hour == null)) throw new BadRequestException('Нужны оба: day и hour');
    const at = q.day != null && q.hour != null ? { day: q.day, hour: q.hour } : undefined;
    return { data: await this.lowering.overview(user, at) };
  }

  /** The plan with settings not saved yet (as if switched on). Reads RentAI only, stores nothing. */
  @Post('preview')
  @HttpCode(200)
  async preview(@CurrentUser() user: JwtPayload, @Body() body: LoweringPreviewDto) {
    return { data: await this.lowering.overview(user, body.at, body.settings) };
  }

  @Put('settings')
  async save(@CurrentUser() user: JwtPayload, @Body() body: LoweringSaveDto) {
    return { data: await this.lowering.saveSettings(user, body) };
  }
}
