/**
 * Real Prisma/PostgreSQL regression for daodaoedu/daodao#639 TP-04.
 * 燈塔總覽只列燈塔系列的場次；共同挑戰（programs.kind='challenge'）由內部後台管理，
 * 出現在總覽時「編輯場次設定」會落到不列挑戰系列的系列頁空狀態。
 * Run only against a disposable DB bootstrapped from the canonical storage schema:
 * COHORT_KIND_TEST_DATABASE_URL=postgresql://.../daodao639_kind \
 * pnpm exec jest --runInBand --testMatch '<rootDir>/src/services/__tests__/cohort-organization-list-kind.postgres.ts'
 */
jest.mock('../database/prisma.service', () => {
  const { PrismaClient } = jest.requireActual('../../../generated/prisma');
  return { prisma: new PrismaClient({ datasourceUrl: process.env.COHORT_KIND_TEST_DATABASE_URL }) };
});

import { prisma } from '../database/prisma.service';
import { cohortService } from '../cohort.service';
import { programService } from '../program.service';

const actor = 63901;
const org = 63901;

beforeAll(async () => {
  const value = process.env.COHORT_KIND_TEST_DATABASE_URL;
  if (!value || !['127.0.0.1', 'localhost'].includes(new URL(value).hostname) || new URL(value).pathname !== '/daodao639_kind') throw new Error('Use the disposable daodao639_kind database explicitly');
  const statements = [
    'TRUNCATE contacts, users, organization, programs, cohorts RESTART IDENTITY CASCADE',
    "INSERT INTO roles (id, name) VALUES (2, 'User') ON CONFLICT DO NOTHING",
    "INSERT INTO contacts (id,email) VALUES (63901,'kind-owner@example.invalid')",
    "INSERT INTO users (id,external_id,mongo_id,nickname,role_id,contact_id,tag_list,verified,is_active,is_open_profile,custom_id) VALUES (63901,'00000000-0000-4000-8000-000000063901','kind63901','帶領人',2,63901,ARRAY[]::text[],true,true,true,'kind63901')",
    "INSERT INTO organization (id,name,status,timezone) VALUES (63901,'混合組織','active','Asia/Taipei')",
    "INSERT INTO organization_members (organization_id,user_id,role) VALUES (63901,63901,'owner')",
    "INSERT INTO programs (id,organization_id,name,kind) VALUES (63901,63901,'燈塔系列','lighthouse'),(63902,63901,'共同挑戰','challenge')",
    "INSERT INTO cohorts (id,program_id,slug,display_name,start_date,end_date,status,visibility) VALUES (63901,63901,'lh','燈塔場次','2027-01-04','2027-01-17','published','private'),(63902,63902,'ch','挑戰場次','2027-01-04','2027-01-17','published','private')"
  ];
  for (const statement of statements) await prisma.$executeRawUnsafe(statement);
});

afterAll(async () => { await prisma.$disconnect(); });

describe('lighthouse overview cohorts match the programs page', () => {
  it('lists only cohorts of lighthouse programs, so every overview edit link has a program on the programs page', async () => {
    const cohorts = await cohortService.listByOrganization(org, actor);
    const programs = await programService.list(org, actor);
    expect(cohorts.map(cohort => cohort.id)).toEqual([63901]);
    expect(programs.map(program => program.id)).toEqual([63901]);
  });
});
