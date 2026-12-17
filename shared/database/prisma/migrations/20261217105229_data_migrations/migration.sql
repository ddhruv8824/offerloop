-- CreateTable
CREATE TABLE "data_migrations" (
    "name" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "finished_at" TIMESTAMPTZ(3),
    "summary" TEXT,

    CONSTRAINT "data_migrations_pkey" PRIMARY KEY ("name")
);
