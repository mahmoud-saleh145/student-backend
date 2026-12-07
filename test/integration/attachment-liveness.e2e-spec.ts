import type { INestApplication } from '@nestjs/common';
import {
  ContentStatus,
  DeviceStatus,
  EnrollmentState,
  PrismaClient,
  UserRole,
} from '@prisma/client';

import {
  API,
  bootstrapTestApp,
  createCourse,
  createDevice,
  createUser,
  enroll,
  http,
  login,
  resetDatabase,
  shutdownTestApp,
} from './helpers';

/**
 * The media Worker's question about a document URL, over HTTP and against a
 * real PostgreSQL: is `att_<id>` still good for this account?
 *
 * The answer used to arrive after the Worker's two seconds, so the Worker
 * failed open and nobody saw it. It now arrives in time and is obeyed, which
 * makes both directions matter: a student (or teacher) who may open the
 * document must be told `live`, and one who no longer may must not.
 */

const SECRET = 'integration-edge-liveness-secret-32-chars';

let app: INestApplication;
let prisma: PrismaClient;
let attachmentId: string;
let student: { id: string; phone: string };
let teacherId: string;
let courseId: string;
let sectionId: string;
let lessonId: string;

beforeAll(async () => {
  process.env.EDGE_LIVENESS_SECRET = SECRET;
  process.env.EDGE_LIVENESS_ENFORCE = 'true';
  ({ app, prisma } = await bootstrapTestApp());
});

beforeEach(async () => {
  await resetDatabase(prisma);
  const teacher = await createUser(prisma, { role: UserRole.TEACHER });
  teacherId = teacher.id;
  const course = await createCourse(prisma, { teacherId });
  courseId = course.id;
  const section = course.sections[0]!;
  sectionId = section.id;
  lessonId = section.lessons[0]!.id;
  const attachment = await prisma.attachment.create({
    data: { courseId, lessonId, title: 'Notes', objectKey: 'attachments/notes.pdf' },
  });
  attachmentId = attachment.id;

  student = await createUser(prisma);
  await createDevice(prisma, student.id);
  await enroll(prisma, student.id, courseId);
  await login(app, student.phone);
});

afterAll(async () => {
  delete process.env.EDGE_LIVENESS_SECRET;
  delete process.env.EDGE_LIVENESS_ENFORCE;
  await shutdownTestApp();
});

const probe = async (uid: string, id = attachmentId) => {
  const res = await http(app)
    .get(`${API}/playback/tickets/att_${id}/state`)
    .query({ uid })
    .set('x-edge-secret', SECRET)
    .expect(200);
  return (res.body.data ?? res.body).live as boolean;
};

describe('attachment ticket liveness against PostgreSQL', () => {
  it('answers nobody without the edge secret', async () => {
    await http(app)
      .get(`${API}/playback/tickets/att_${attachmentId}/state`)
      .query({ uid: student.id })
      .expect(401);
  });

  it('keeps an enrolled student, on a signed-in authorised device', async () => {
    await expect(probe(student.id)).resolves.toBe(true);
  });

  it('refuses a student who never enrolled, and an account that does not exist', async () => {
    const stranger = await createUser(prisma);
    await createDevice(prisma, stranger.id, 'stranger-device');
    await login(app, stranger.phone, 'stranger-device');
    await expect(probe(stranger.id)).resolves.toBe(false);
    await expect(probe('no-such-user')).resolves.toBe(false);
  });

  it('refuses once the enrolment is revoked', async () => {
    await prisma.enrollment.updateMany({
      where: { userId: student.id },
      data: { state: EnrollmentState.REVOKED },
    });
    await expect(probe(student.id)).resolves.toBe(false);
  });

  it('refuses once every session is revoked', async () => {
    await prisma.session.updateMany({
      where: { userId: student.id },
      data: { status: 'REVOKED' },
    });
    await expect(probe(student.id)).resolves.toBe(false);
  });

  it('refuses a protected document once the device is no longer authorised', async () => {
    await prisma.device.updateMany({
      where: { userId: student.id },
      data: { status: DeviceStatus.REVOKED },
    });
    await expect(probe(student.id)).resolves.toBe(false);
    await prisma.attachment.update({
      where: { id: attachmentId },
      data: { isProtected: false },
    });
    await expect(probe(student.id)).resolves.toBe(true);
  });

  it('refuses a deleted document and an unpublished lesson or section', async () => {
    await prisma.lesson.update({
      where: { id: lessonId },
      data: { status: ContentStatus.DRAFT },
    });
    await expect(probe(student.id)).resolves.toBe(false);
    await prisma.lesson.update({
      where: { id: lessonId },
      data: { status: ContentStatus.PUBLISHED },
    });
    await prisma.courseSection.update({
      where: { id: sectionId },
      data: { status: ContentStatus.DRAFT },
    });
    await expect(probe(student.id)).resolves.toBe(false);
    await prisma.courseSection.update({
      where: { id: sectionId },
      data: { status: ContentStatus.PUBLISHED },
    });
    await expect(probe(student.id)).resolves.toBe(true);
    await prisma.attachment.update({
      where: { id: attachmentId },
      data: { deletedAt: new Date() },
    });
    await expect(probe(student.id)).resolves.toBe(false);
  });

  it("keeps the course's teacher and an administrator, without a device, on a draft too", async () => {
    const admin = await createUser(prisma, { role: UserRole.ADMIN });
    for (const id of [teacherId, admin.id]) {
      const user = await prisma.user.findUniqueOrThrow({ where: { id } });
      await login(app, user.phone, `dashboard-${id}`, 'web');
    }
    await prisma.device.deleteMany({ where: { userId: { in: [teacherId, admin.id] } } });
    await prisma.lesson.update({
      where: { id: lessonId },
      data: { status: ContentStatus.DRAFT },
    });
    await expect(probe(teacherId)).resolves.toBe(true);
    await expect(probe(admin.id)).resolves.toBe(true);
  });

  it('refuses a teacher of another course', async () => {
    const other = await createUser(prisma, { role: UserRole.TEACHER });
    await login(app, other.phone, 'other-dashboard', 'web');
    await expect(probe(other.id)).resolves.toBe(false);
  });
});
