plugins {
    `java-library`
}

dependencies {
    api(project(":drycommit-core-kt"))
    api("io.fabric8:kubernetes-client:8.0.0")

    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}
