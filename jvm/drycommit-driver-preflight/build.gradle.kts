plugins {
    `java-library`
}

dependencies {
    api(project(":drycommit-core-kt"))

    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}
