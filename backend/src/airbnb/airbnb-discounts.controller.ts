import { Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';
import { AirbnbDiscountsService } from './airbnb-discounts.service';

/** Discounts read from Airbnb for «Настройки площадок». Nothing here writes to Airbnb. */
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles('OWNER', 'MANAGER')
@Controller('pricing/airbnb-discounts')
export class AirbnbDiscountsController {
  constructor(private readonly discounts: AirbnbDiscountsService) {}

  /** What was last read (no call to Zodomus); `{ enabled: false }` while the switch is off. */
  @Get(':propertyId')
  async view(@CurrentUser() user: JwtPayload, @Param('propertyId', ParseUUIDPipe) propertyId: string) {
    return { data: await this.discounts.view(user, propertyId) };
  }

  @Post(':propertyId/read')
  @HttpCode(200)
  async read(@CurrentUser() user: JwtPayload, @Param('propertyId', ParseUUIDPipe) propertyId: string) {
    return { data: await this.discounts.readNow(user, propertyId) };
  }
}
